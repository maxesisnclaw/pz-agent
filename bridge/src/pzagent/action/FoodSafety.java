package pzagent.action;

import zombie.entity.components.fluids.FluidContainer;
import zombie.inventory.types.Food;

import java.util.ArrayList;
import java.util.List;

/** Reasons an item should not be swallowed; an empty list means it is safe to consume. */
public final class FoodSafety {
    /** Vanilla refuses to drink from containers bigger than this (litres): they are poured, not sipped. */
    public static final float MAX_SIPPABLE_CAPACITY = 3.0f;

    private FoodSafety() { }

    public static List<String> foodProblems(Food food) {
        List<String> problems = new ArrayList<>();
        if (food.isRotten()) {
            problems.add("rotten");
        }
        if (food.isPoison()) {
            problems.add("poison");
        }
        if (food.isTainted()) {
            problems.add("tainted");
        }
        if (food.isbDangerousUncooked() && !food.isCooked()) {
            problems.add("raw_uncooked");
        }
        if (food.isBurnt()) {
            problems.add("burnt");
        }
        if (food.isFrozen()) {
            problems.add("frozen");
        }
        if (food.isSealed()) {
            problems.add("sealed_needs_opening");
        }
        if (food.isSpice()) {
            problems.add("spice");
        }
        return problems;
    }

    public static boolean nourishing(Food food) {
        return food.getHungerChange() < 0;
    }

    public static List<String> fluidProblems(FluidContainer fluid) {
        List<String> problems = new ArrayList<>();
        if (fluid.isEmpty()) {
            problems.add("empty");
        }
        if (fluid.isTainted()) {
            problems.add("tainted");
        }
        if (fluid.isPoisonous()) {
            problems.add("poisonous");
        }
        if (fluid.getCapacity() > MAX_SIPPABLE_CAPACITY) {
            problems.add("too_large_to_drink_from");
        }
        if (!fluid.canPlayerEmpty()) {
            problems.add("sealed");
        }
        return problems;
    }
}
