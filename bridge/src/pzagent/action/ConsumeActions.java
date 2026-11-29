package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import pzagent.world.Squares;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.CharacterStat;
import zombie.characters.IsoPlayer;
import zombie.entity.components.fluids.FluidContainer;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.Food;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;

import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** eat and drink: both queue the game's own timed actions after pulling the item into the main inventory. */
public final class ConsumeActions {
    private static final int WATER_SOURCE_RADIUS = 6;
    private static final float MIN_DRINK_FRACTION = 0.05f;

    private ConsumeActions() { }

    public static Map<String, Object> eat(IsoPlayer player, Request request) {
        Inventories.Located located = request.has("itemId")
                ? requireCarried(player, (int) request.requireNumber("itemId"))
                : pickSafestFood(player);
        if (!(located.item() instanceof Food food)) {
            throw ApiException.conflict("not_food", located.item().getName() + " is not food");
        }
        List<String> problems = FoodSafety.foodProblems(food);
        if (!problems.isEmpty()) {
            throw new ApiException(409, "unsafe_food", food.getName() + " is not safe to eat",
                    Json.obj("problems", problems));
        }
        double fraction = Math.max(0.01, Math.min(1.0, request.number("percent", 1.0)));
        bringToMainInventory(player, located);
        KahluaTable action = TimedActions.newAction("ISEatFoodAction", player, food, fraction);
        return queuedResult("ISEatFoodAction", located.item(), TimedActions.enqueue(action));
    }

    public static Map<String, Object> drink(IsoPlayer player, Request request) {
        if (request.has("itemId")) {
            return drinkFromItem(player, requireCarried(player, (int) request.requireNumber("itemId")), request);
        }
        Optional<Inventories.Located> drinkable = pickDrinkable(player);
        if (drinkable.isPresent()) {
            return drinkFromItem(player, drinkable.get(), request);
        }
        return drinkFromWorldWater(player);
    }

    private static Map<String, Object> drinkFromItem(IsoPlayer player, Inventories.Located located, Request request) {
        FluidContainer fluid = located.item().getFluidContainer();
        if (fluid == null) {
            throw ApiException.conflict("not_a_fluid_container", located.item().getName() + " holds no fluid");
        }
        List<String> problems = FoodSafety.fluidProblems(fluid);
        if (!problems.isEmpty()) {
            throw new ApiException(409, "unsafe_drink", located.item().getName() + " cannot be drunk safely",
                    Json.obj("problems", problems));
        }
        double fraction = request.has("percent")
                ? Math.max(MIN_DRINK_FRACTION, Math.min(1.0, request.requireNumber("percent")))
                : fractionThatQuenchesThirst(player, fluid);
        bringToMainInventory(player, located);
        KahluaTable action = TimedActions.newAction("ISDrinkFluidAction", player, located.item(), fraction);
        Map<String, Object> result = queuedResult("ISDrinkFluidAction", located.item(), TimedActions.enqueue(action));
        result.put("mode", "inventory_item");
        result.put("fraction", Math.round(fraction * 100.0) / 100.0);
        return result;
    }

    private static Map<String, Object> drinkFromWorldWater(IsoPlayer player) {
        IsoObject source = nearestWaterSource(player)
                .orElseThrow(() -> new ApiException(409, "no_water", "no drinkable fluid carried and no clean water source within "
                        + WATER_SOURCE_RADIUS + " tiles"));
        boolean reachable = Lua.truthy(Lua.call("luautils", "walkAdjObject", player, source, true, true));
        if (!reachable) {
            throw ApiException.conflict("unreachable", "no free tile next to the water source");
        }
        KahluaTable action = TimedActions.newAction("ISTakeWaterAction", player, null, source, source.isTaintedWater());
        Map<String, Object> result = Json.obj("mode", "water_source",
                "source", Json.obj("object", source.getObjectName(), "sprite", source.getSpriteName(),
                        "x", source.getSquare().getX(), "y", source.getSquare().getY(), "z", source.getSquare().getZ()),
                "queued", List.of(Json.obj("type", "ISTakeWaterAction")));
        result.put("accepted", TimedActions.enqueue(action));
        return result;
    }

    private static double fractionThatQuenchesThirst(IsoPlayer player, FluidContainer fluid) {
        float thirst = player.getStats().get(CharacterStat.THIRST);
        float units = Math.min(thirst * 2, fluid.getAmount());
        return Math.max(MIN_DRINK_FRACTION, Math.min(1.0, units / fluid.getAmount()));
    }

    private static Inventories.Located requireCarried(IsoPlayer player, int itemId) {
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found",
                    "item " + itemId + " is not carried (move it to the inventory first)");
        }
        return located;
    }

    private static Inventories.Located pickSafestFood(IsoPlayer player) {
        return Inventories.allItems(player).stream()
                .filter(located -> located.item() instanceof Food food
                        && FoodSafety.nourishing(food) && FoodSafety.foodProblems(food).isEmpty())
                .max(Comparator.comparingDouble(located -> -((Food) located.item()).getHungerChange()))
                .orElseThrow(() -> new ApiException(409, "no_safe_food",
                        "nothing safe to eat is carried (rotten, raw, poisonous and sealed food is skipped)"));
    }

    private static Optional<Inventories.Located> pickDrinkable(IsoPlayer player) {
        return Inventories.allItems(player).stream()
                .filter(located -> isGoodDrink(located.item().getFluidContainer()))
                .max(Comparator.comparingDouble((Inventories.Located located) ->
                        located.item().getFluidContainer().isFilledWithCleanWater() ? 1000 : 0)
                        .thenComparingDouble(located -> located.item().getFluidContainer().getAmount()));
    }

    private static boolean isGoodDrink(FluidContainer fluid) {
        return fluid != null && FoodSafety.fluidProblems(fluid).isEmpty() && fluid.isWaterSource();
    }

    private static Optional<IsoObject> nearestWaterSource(IsoPlayer player) {
        IsoObject best = null;
        double bestDistance = Double.MAX_VALUE;
        for (IsoGridSquare square : Squares.around(player, WATER_SOURCE_RADIUS)) {
            for (IsoObject object : square.getObjects()) {
                double distance = Squares.distanceToSquare(player, square);
                if (object.hasFluid() && !object.isTaintedWater() && object.getFluidAmount() > 0 && distance < bestDistance) {
                    best = object;
                    bestDistance = distance;
                }
            }
        }
        return Optional.ofNullable(best);
    }

    private static void bringToMainInventory(IsoPlayer player, Inventories.Located located) {
        if (!Inventories.MAIN.equals(located.containerKey())) {
            Lua.call("ISInventoryPaneContextMenu", "transferIfNeeded", player, located.item());
        }
    }

    static Map<String, Object> queuedResult(String actionType, InventoryItem item, boolean accepted) {
        return Json.obj("accepted", accepted,
                "queued", List.of(Json.obj("type", actionType, "itemId", item.getID(), "name", item.getName())));
    }
}
